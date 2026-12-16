// The OpenSSH deploy-key encoding and the first-boot bootstrap idea are adapted from
// @alchemy.run/hetzner@2.0.0-beta.87 (Apache-2.0), src/Server.ts; modified.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { afterAction } from "../internal/actionWait.ts";
import { budgetsFor, type WaitBudget } from "../internal/budget.ts";
import { membersOf, pick, rejectedFields, same } from "../internal/fields.ts";
import {
  belongsTo,
  generationOf,
  isAlchemyOwned,
  markerOf,
  ownerOf,
  withOwner,
  withoutOwner,
} from "../internal/ownership.ts";
import {
  resolveScope,
  type Scope,
  type TeamProp,
  type ZoneAttribute,
  type ZoneProp,
} from "../internal/scope.ts";
import { waitFor, WaitFailed, WaitTimeout } from "../internal/wait.ts";
import type { Providers } from "../Providers.ts";
import * as Cloud from "../sdk/services/cloud.ts";
import { hostKeyOf, probeSsh, SshReadiness, type SshProbe, type SshServices } from "./Ssh.ts";

/** `<type> <base64>` of a public key line we generated (always well-formed). */
const hostKeyOfLine = (line: string): string => hostKeyOf(line) ?? line;

const TYPE = "BetterStack.Cloud.Server";

/** Props of {@link Server}. */
export interface ServerProps
  extends
    Omit<
      Cloud.CreateServerRequest,
      | "teamId"
      | "availabilityZone"
      | "name"
      | "sshKeys"
      | "userData"
      | "term"
      // Only in the create's answer; the deploy key logs in.
      | "rootPassword"
      // The API can't change them after the create.
      | "cloudflareRecords"
    >,
    TeamProp,
    ZoneProp {
  /**
   * The server's name, unique among the organization's servers that aren't
   * destroyed or terminated. Defaults to a unique lowercase name generated
   * from the stack, stage and logical id. Changes in place (a rename); a
   * replacement that keeps an explicit name deletes the old server first.
   */
  name?: string;
  /**
   * Slugs of your own `Cloud.SshKey`s to authorize for `root`. Optional: the
   * server always gets Alchemy's deploy key as well (unless `bootstrap` is
   * `false`). Changes in place through attach/detach actions; only keys this
   * prop listed before are detached, so keys attached elsewhere (an
   * `SshKey`'s `serverIds`) are left alone.
   */
  sshKeys?: Array<string>;
  /**
   * A cloud-init `#cloud-config` document or a script starting with `#!`,
   * run on the first boot, at most 32 KiB. The API never returns it.
   * Without it, Alchemy sends its own bootstrap script (it preinstalls
   * Node.js for `Cloud.Service`); with it, your document is sent unchanged
   * instead (the Cloud API takes one document, not a multipart one) and
   * `Cloud.Service` installs Node.js over SSH when it is missing. Cloud-init
   * runs once, so changing it replaces the server.
   */
  userData?: string | Redacted.Redacted<string>;
  /**
   * The billing term: `monthly` (the default) or `annual`. `annual` commits
   * you to paying for a whole year. The server's public IPs and add-ons are
   * billed on the same term. Changes in place.
   */
  term?: "monthly" | "annual";
  /**
   * Whether Alchemy manages a deploy key for the server and proves it
   * answers SSH before the deploy continues. `false` makes a plain server:
   * no deploy key, no bootstrap script, no SSH check, and so no
   * `Cloud.Ssh` / `Cloud.Service` without your own key. The API creates no
   * server without a key, so list at least one in `sshKeys`. Changing it
   * replaces the server.
   *
   * @default true
   */
  bootstrap?: boolean;
}

/** Attributes of {@link Server}: the server as the API returns it, plus how to reach it. */
export interface ServerAttributes
  extends
    Omit<
      Cloud.Server,
      "id" | "name" | "status" | "serverType" | "sshKeys" | "networkIds" | "firewallIds"
    >,
    ZoneAttribute {
  /** The server's ID. */
  id: string;
  /** Same as {@link id}: lets props that take a `serverId` accept the server's attributes. */
  serverId: string;
  /** The server's name. */
  name: string;
  /** The server's power and lifecycle status; `running` after every successful deploy. */
  status: string;
  /** The server type, such as `AM1`. */
  serverType: string;
  /** Slugs of every SSH key on the server, the deploy key included. */
  sshKeys: Array<string>;
  /** IDs of the private networks the server is attached to. */
  networkIds: Array<string>;
  /** IDs of the firewalls attached to the server (at most one). */
  firewallIds: Array<string>;
  /** The first public IPv4 address, or `undefined` for a server without one (`publicIpv4: false`). */
  ipv4: string | undefined;
  /** The first public IPv6 address, or `undefined`. */
  ipv6: string | undefined;
  /** The address to SSH to: {@link ipv4}, else {@link ipv6}. */
  sshHost: string | undefined;
  /** The user to SSH as: always `root` on Better Stack Cloud. */
  sshUser: string;
  /**
   * The Alchemy-managed deploy key's private half (OpenSSH format), kept in
   * state. `Cloud.Ssh` and `Cloud.Service` log in with it. `undefined` for
   * `bootstrap: false` and for looked-up or adopted servers Alchemy did not
   * create (until a deploy installs a new deploy key).
   */
  privateKey?: Redacted.Redacted<string> | undefined;
  /** Slug of the deploy key's `SshKey` (not a stack resource: the server creates and deletes it). */
  deployKeySlug?: string | undefined;
  /** The deploy key's public half (`ssh-ed25519 …`). */
  deployPublicKey?: string | undefined;
  /**
   * Deploy keys of earlier servers of this resource that were deleted out of
   * band, which the API still refused to delete (a destroyed server's record
   * holds its keys for a while). Every later deploy retries them, and
   * `destroy` fails until they are gone, so none is left behind.
   */
  staleDeployKeySlugs?: Array<string> | undefined;
  /**
   * The server's SSH host key (`ssh-ed25519 <base64>`), required by every
   * connection `Cloud.Ssh` / `Cloud.Service` make (`StrictHostKeyChecking=yes`
   * against a per-session `known_hosts`). See "SSH host keys" above for how it
   * was obtained: {@link hostKeyTrust}.
   */
  hostPublicKey?: string | undefined;
  /**
   * How {@link hostPublicKey} is known. `pinned`: Alchemy generated the host
   * key pair and installed it through the first-boot bootstrap, so even the
   * first connection was verified. `first-use`: learned from the server on
   * the first login (a server with your own `userData`, or one Alchemy took
   * back or adopted), then required on every later connection. `undefined`:
   * none known (`bootstrap: false`, looked-up servers): each session trusts
   * the key it is shown.
   */
  hostKeyTrust?: "pinned" | "first-use" | undefined;
  /** The reserved IPs this stack assigned (the API never returns them). */
  reservedIpIds?: Array<string> | undefined;
  /**
   * The reserved IPs the server was created with: its boot addresses. The API
   * refuses to unassign them (`IpIsPrimary`), so removing one from
   * `reservedIpIds` replaces the server.
   */
  bootReservedIpIds?: Array<string> | undefined;
  /** Whether the server was created with a public IPv4 address (the API never returns it). */
  publicIpv4?: boolean | undefined;
}

/**
 * What a server collects from what binds to it (`Cloud.MountVolume`,
 * `Cloud.Service` environment), as on `@alchemy.run/hetzner`'s `Server`.
 */
export interface ServerBinding {
  /** Environment variables collected from bindings. */
  env?: Record<string, any>;
  /** Volumes to attach and mount, from `Cloud.MountVolume`. */
  volumes?: Array<{ volumeId: string; path: string }>;
}

/** Props for {@link Server.lookup}: a server this stack doesn't manage, by id or by name. */
export interface ServerLookup {
  /** The server's ID. */
  id?: string;
  /** The server's name (unique among live servers). */
  name?: string;
  /** Zone it lives in, such as `us-west-2a`. Defaults to the credentials' zone. */
  availabilityZone?: string;
}

export type Server = Resource<
  "BetterStack.Cloud.Server",
  ServerProps,
  ServerAttributes,
  ServerBinding,
  Providers,
  ServerLookup
>;

/**
 * A Better Stack Cloud server: a virtual machine running Ubuntu, with NVMe
 * storage, public IPv4 and IPv6, private networks and a firewall, billed
 * hourly up to a monthly cap. It is both a compute primitive and the host
 * `Cloud.Service` and `Cloud.Website.*` deploy code onto.
 *
 * **Sizes and images.** `serverType` is a type name such as `AM1` (the
 * smallest) or `AM4`; `image` is an image slug such as `ubuntu-26-04`. List
 * them with the Cloud lookups (`listServerType` / `listImage` in the SDK,
 * `betterstack server-type list` / `betterstack image list` in the CLI).
 *
 * **Billing.** `term` defaults to `monthly`. `annual` commits you to a full
 * year of the server (about two months cheaper); leave it out unless you
 * mean that.
 *
 * **What replaces, what changes in place.** `image`, `userData`,
 * `bootstrap`, `publicIpv4`, `placementGroupId`, `ddosProtection`,
 * `observability`, `nestedVirtualization`, `teamId` and `availabilityZone`
 * replace the server (a new server is created, dependents move to it, the
 * old one is deleted; with an explicit `name` or shared `reservedIpIds` the
 * old one is deleted first). Everything else changes in place: `name`,
 * `metadata`, `subdomain`, `term`, `aiEngineerAccess` and
 * `vulnerabilityMonitoring` through an update; `serverType` through a rescale (the server reboots, and the deploy
 * waits until it runs again with the new type); `networkIds`,
 * `firewallIds` and `sshKeys` through attach/detach actions; reserved IPs
 * ADDED to `reservedIpIds` after the create through assign/unassign. The
 * reserved IPs a server is created with are its boot addresses: the API
 * won't unassign them, so removing one replaces the server. A list prop left
 * out is not managed: only items it listed before are ever detached. A prop
 * that points at a resource created or replaced in the same deploy (a new
 * `PlacementGroup`'s id, say) is not known at plan time: when it is a
 * replacing prop, the plan replaces the server.
 *
 * **Networking.** The attributes carry `ipv4`, `ipv6`, `privateIps` (one
 * address per attached network) and `ipAddresses`. Give a server a fixed
 * address in a network with `Cloud.ServerPrivateIp`, block storage with
 * `Cloud.Volume`, a stable public address with `reservedIpIds`.
 *
 * **The deploy key, and SSH.** For every server it creates, Alchemy
 * generates an ed25519 key pair, registers the public half as a team SSH key
 * (slug `<stack>-<id>-<stage>-…-deploy-<hex>`, in `deployKeySlug`) installed on
 * the server at first boot, and keeps the private half `Redacted` in the
 * server's state (`privateKey`). A deploy returns only once the server is
 * `running` **and** an SSH login as `root` with that key has succeeded, so
 * the next resource can SSH in at once. Open a session with `Cloud.Ssh`, or
 * by hand: `ssh -i <privateKey file> root@<sshHost>`. Deleting the server
 * detaches every key from it and then deletes the deploy key.
 *
 * **SSH host keys.** Every connection checks the server's host key — never
 * `StrictHostKeyChecking=no`. For a server it creates with its own bootstrap
 * (no `userData`), Alchemy generates the ed25519 host key pair locally and
 * the bootstrap installs it as `/etc/ssh/ssh_host_ed25519_key` before
 * anything else; `hostPublicKey` holds the public half (`hostKeyTrust:
 * "pinned"`), so even the very first login (the deploy's readiness check)
 * only succeeds against that key — until the bootstrap has swapped the
 * key, logins are refused and retried. The private half travels in the
 * server's `user_data` only (never in state); anyone who can read the
 * server's user data (root on it, Better Stack) could impersonate the host.
 * A server with your own `userData` can't be given the key (the Cloud API
 * takes one first-boot document), nor can one Alchemy recovers or adopts:
 * those are trust-on-first-use — the key shown at the first login is
 * recorded (`hostKeyTrust: "first-use"`) and required from then on. With
 * `bootstrap: false` (and for looked-up servers) no key is known: each
 * `Cloud.Ssh` session trusts the key it is shown and logs a warning. A
 * mismatch fails with `SshError` `reason: "host-key-mismatch"` and sends
 * nothing.
 *
 * Waits are bounded: 15 minutes for a create, 30 for a rescale, 5 for an
 * attachment and for SSH, 10 for a delete; each fails with a typed
 * `WaitTimeout` (or `WaitFailed` when the server reaches `stopped`,
 * `destroyed`, `terminating` or `terminated`). A create whose server fails
 * deletes it again; one that times out leaves it, and the next deploy finds
 * it by name and carries on.
 *
 * **Ownership.** Every object the stack creates carries an `alchemy` entry in its
 * `metadata` (`<stack>/<stage>/<resource id>#<instance>`), added on every write and left
 * out of the attributes and of diffs; your own keys are untouched (it takes one of the
 * 10 slots). A deploy that lost track of an object it created (a create that failed
 * or timed out after the API accepted it) finds it by that marker and converges it
 * instead of creating another; `list` (and so `alchemy nuke`) returns only
 * Alchemy-created objects; an object with the same name but no marker of this
 * resource is taken over only with `--adopt`.
 *
 * **`PaymentRequired` on the first create.** The first billable create of an
 * account can be refused with a typed `PaymentRequired` (HTTP 402
 * `payment_required`) whose message carries a payment link. Paying through
 * that link creates the object FROM THE REFUSED REQUEST, later and outside
 * the deploy (observed live 2026-12-01 for a server: our name, ownership
 * marker, type and `ssh_keys`). Deploy again after paying: the deploy finds
 * the object by its ownership marker and converges it instead of creating a
 * second one (proven offline; a recovered server's host key is then
 * trust-on-first-use and its deploy key is replaced).
 *
 * **Verified live** (one `AM1` in `us-west-2a`, 2026-12-01): `AM1` +
 * `ubuntu-26-04` boot to `running`; deploy-key login as `root`; Node.js 26
 * from NodeSource through the bootstrap; rename and `metadata` in place (the
 * ownership marker survives); network attach/detach and firewall
 * detach/attach in place; a private IP configured on the interface; delete
 * removes the server and its deploy key. NOT live-verified: rescale,
 * replacement, reserved IPs, server pools, `bootstrap: false`, your own
 * `userData`, and the host-key pinning described above (added after that
 * run; proven offline and against a fake `ssh` only).
 *
 * @see https://betterstack.com/docs/cloud/servers/
 *
 * ### Creating a server
 * **Example:** The smallest server
 * ```typescript
 * const server = yield* BetterStack.Cloud.Server("web", {
 *   serverType: "AM1",
 *   image: "ubuntu-26-04",
 * });
 * ```
 *
 * **Example:** Named, with your own key, tags and a monthly term
 * ```typescript
 * const key = yield* BetterStack.Cloud.SshKey("laptop", {
 *   publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a me@example.com",
 * });
 * const server = yield* BetterStack.Cloud.Server("api", {
 *   name: "api-1",
 *   serverType: "AM1",
 *   image: "ubuntu-26-04",
 *   term: "monthly",
 *   sshKeys: [key.slug],
 *   metadata: { role: "api" },
 * });
 * ```
 *
 * ### Networking
 * **Example:** A private network and a firewall
 * ```typescript
 * const network = yield* BetterStack.Cloud.Network("private", {
 *   ipPrefix: "10.0.0.0",
 *   ipPrefixLength: 24,
 * });
 * const firewall = yield* BetterStack.Cloud.Firewall("public", {});
 * const server = yield* BetterStack.Cloud.Server("web", {
 *   serverType: "AM1",
 *   image: "ubuntu-26-04",
 *   networkIds: [network.id],
 *   firewallIds: [firewall.id],
 * });
 * ```
 *
 * ### First boot
 * **Example:** A cloud-config document
 * ```typescript
 * const server = yield* BetterStack.Cloud.Server("web", {
 *   serverType: "AM1",
 *   image: "ubuntu-26-04",
 *   userData: `#cloud-config
 * packages:
 *   - nginx`,
 * });
 * ```
 *
 * ### SSH
 * **Example:** Run a command with the deploy key
 * ```typescript
 * const ssh = yield* BetterStack.Cloud.Ssh(server);
 * const { stdout } = yield* ssh.exec("uname -a");
 * ```
 *
 * ### Looking up an existing server
 * A looked-up server has no `privateKey`: Alchemy holds deploy keys only
 * for servers it created.
 *
 * **Example:** Reference a server by name
 * ```typescript
 * const existing = BetterStack.Cloud.Server.lookup({ name: "web-1" });
 * ```
 *
 * @resource
 * @product Cloud
 */
export const Server = Resource<Server>("BetterStack.Cloud.Server");

/** The composed first-boot document is over the Cloud API's 32 KiB `user_data` limit. */
/** Deploy keys a destroyed server still holds could not be deleted yet; destroy again later. */
export class ServerDeployKeysHeld extends Data.TaggedError("ServerDeployKeysHeld")<{
  readonly message: string;
  readonly slugs: ReadonlyArray<string>;
}> {}

export class ServerUserDataTooLarge extends Data.TaggedError("ServerUserDataTooLarge")<{
  readonly message: string;
  readonly bytes: number;
  readonly limit: number;
}> {}

/** Statuses a create never recovers from (catalog `waits.create.failure`). */
const CREATE_FAILED = new Set(["stopped", "destroyed", "terminating", "terminated"]);
/** Statuses that, without the requested type, end a rescale (catalog rescale wait). */
const RESCALE_FAILED = new Set(["running", "stopped", "destroyed", "terminating", "terminated"]);
/** A server that still answers but is gone (catalog `goneWhen`). */
const GONE = new Set(["destroyed", "terminated"]);

/** Default budgets: what the live API takes, with margin. Tests shrink them via `WaitBudgets`. */
const DEFAULTS = {
  create: { timeout: "15 minutes", interval: "5 seconds" },
  rescale: { timeout: "30 minutes", interval: "5 seconds" },
  attach: { timeout: "5 minutes", interval: "2 seconds" },
  ssh: { timeout: "5 minutes", interval: "5 seconds" },
  delete: { timeout: "10 minutes", interval: "3 seconds" },
  releaseKeys: { timeout: "1 minute", interval: "2 seconds" },
  deployKeyDelete: { timeout: "2 minutes", interval: "5 seconds" },
  reservedIp: { timeout: "15 minutes", interval: "15 seconds" },
} satisfies Record<string, WaitBudget>;

/** Cloud's `user_data` limit. */
const MAX_USER_DATA_BYTES = 32 * 1024;

/**
 * Preinstall Node.js so `Cloud.Service`'s first deploy does not have to.
 * Never fails the boot: `Cloud.Service` installs Node.js over SSH if this
 * did not manage to.
 */
export const DEPLOY_BOOTSTRAP = `#!/bin/bash
set -uo pipefail
export HOME=/root
__ALCHEMY_HOST_KEY__if ! command -v curl >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1; then
  apt-get update || true
  DEBIAN_FRONTEND=noninteractive apt-get install -y curl unzip ca-certificates || true
fi
if ! command -v node >/dev/null 2>&1; then
  for attempt in 1 2 3; do
    curl -fsSL https://deb.nodesource.com/setup_26.x | bash - && DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs && break
    sleep 5
  done
fi
exit 0
`;

/** An ed25519 host key pair Alchemy installs on a server it creates (OpenSSH format). */
export interface HostKeyPair {
  /** `ssh-ed25519 <base64> alchemy-host`. */
  readonly publicKey: string;
  readonly privateKey: string;
}

/**
 * The bootstrap with `hostKey` installed as the server's ed25519 host key,
 * FIRST (before the slow package installs), then sshd restarted so it
 * presents it. Without a key: {@link DEPLOY_BOOTSTRAP} as before.
 */
export const deployBootstrap = (hostKey?: HostKeyPair): string =>
  DEPLOY_BOOTSTRAP.replace(
    "__ALCHEMY_HOST_KEY__",
    hostKey === undefined
      ? ""
      : [
          `umask 077`,
          `cat > /etc/ssh/ssh_host_ed25519_key <<'ALCHEMY_HOST_KEY'`,
          hostKey.privateKey.trimEnd(),
          `ALCHEMY_HOST_KEY`,
          `printf '%s\\n' '${hostKey.publicKey}' > /etc/ssh/ssh_host_ed25519_key.pub`,
          `chmod 600 /etc/ssh/ssh_host_ed25519_key`,
          `chmod 644 /etc/ssh/ssh_host_ed25519_key.pub`,
          `umask 022`,
          `systemctl restart ssh.service 2>/dev/null || systemctl restart sshd.service 2>/dev/null || true`,
          ``,
        ].join("\n"),
  );

const revealText = (value: string | Redacted.Redacted<string> | undefined) =>
  value === undefined ? undefined : typeof value === "string" ? value : Redacted.value(value);

/**
 * The `user_data` sent at create: the props' document unchanged, else the
 * bootstrap script (with `bootstrap`), else nothing.
 */
export const composeUserData = (
  userData: string | Redacted.Redacted<string> | undefined,
  bootstrap: boolean,
  hostKey?: HostKeyPair,
): string | undefined => {
  const doc = revealText(userData);
  if (doc !== undefined && doc.trim() !== "") return doc;
  return bootstrap ? deployBootstrap(hostKey) : undefined;
};

// ---------------------------------------------------------------------------
// The deploy key
// ---------------------------------------------------------------------------

const u32be = (n: number) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(n);
  return buf;
};
const sshString = (data: Buffer | string) => {
  const buf = typeof data === "string" ? Buffer.from(data) : data;
  return Buffer.concat([u32be(buf.length), buf]);
};

/** An ed25519 key pair as OpenSSH public + private key files (`ssh -i` rejects PKCS8 ed25519 PEMs on macOS). */
const encodeOpenSshEd25519 = (publicRaw: Buffer, seed: Buffer, comment: string) => {
  const algo = Buffer.from("ssh-ed25519");
  const pubBlob = Buffer.concat([sshString(algo), sshString(publicRaw)]);
  const publicKey = `ssh-ed25519 ${pubBlob.toString("base64")} ${comment}`;
  const check = randomBytes(4);
  let inner = Buffer.concat([
    check,
    check,
    sshString(algo),
    sshString(publicRaw),
    sshString(Buffer.concat([seed, publicRaw])),
    sshString(comment),
  ]);
  const padLen = (8 - (inner.length % 8)) % 8;
  const pad = Buffer.alloc(padLen);
  for (let i = 0; i < padLen; i++) pad[i] = i + 1;
  inner = Buffer.concat([inner, pad]);
  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    sshString("none"),
    sshString("none"),
    sshString(""),
    u32be(1),
    sshString(pubBlob),
    sshString(inner),
  ]);
  const b64 = body.toString("base64");
  const wrapped = b64.match(/.{1,70}/g)?.join("\n") ?? b64;
  return {
    publicKey,
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`,
  };
};

/** A fresh ed25519 deploy key pair in OpenSSH format. */
export const generateDeployKey = Effect.sync(() => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  return encodeOpenSshEd25519(
    spki.subarray(spki.length - 32),
    pkcs8.subarray(pkcs8.length - 32),
    "alchemy-deploy",
  );
});

/** A fresh ed25519 host key pair in OpenSSH format. */
export const generateHostKey: Effect.Effect<HostKeyPair> = Effect.sync(() => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  return encodeOpenSshEd25519(
    spki.subarray(spki.length - 32),
    pkcs8.subarray(pkcs8.length - 32),
    "alchemy-host",
  );
});

interface DeployKey {
  readonly slug: string;
  readonly publicKey: string;
  readonly privateKey: Redacted.Redacted<string>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The mutable server fields `update_server` carries. */
const UPDATE_FIELDS = [
  "name",
  "metadata",
  "subdomain",
  "term",
  "aiEngineerAccess",
  "vulnerabilityMonitoring",
] as const;
/** Props whose change replaces the server. */
const REPLACE_FIELDS = [
  "ddosProtection",
  "image",
  "nestedVirtualization",
  "observability",
  "placementGroupId",
  "publicIpv4",
  "userData",
] as const;

const strings = (value: unknown): Array<string> =>
  Array.isArray(value) ? value.filter((v) => v !== undefined && v !== null).map(String) : [];

/** The failures of the server's attach / detach actions (each its own documented union). */
type AddError =
  | Cloud.AttachNetworkError
  | Cloud.AttachFirewallError
  | Cloud.AttachSshKeyError
  | Cloud.AssignReservedIpError;
type RemoveError =
  | Cloud.DetachNetworkError
  | Cloud.DetachFirewallError
  | Cloud.DetachSshKeyError
  | Cloud.UnassignReservedIpError;

const isTag =
  (...tags: ReadonlyArray<string>) =>
  (error: { readonly _tag: string }) =>
    tags.includes(error._tag);

const attempts = (budget: WaitBudget) =>
  Math.max(
    1,
    Math.ceil(
      Duration.toMillis(Duration.fromInputUnsafe(budget.timeout)) /
        Math.max(1, Duration.toMillis(Duration.fromInputUnsafe(budget.interval))),
    ),
  );

/** Retry `effect` while `retryable` holds, within `budget`. */
const retryWithin = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  retryable: (error: E) => boolean,
  budget: WaitBudget,
) =>
  Effect.retry(effect, {
    while: retryable,
    schedule: Schedule.spaced(Duration.fromInputUnsafe(budget.interval)),
    times: attempts(budget),
  });

const toAttrs = (
  server: Cloud.Server,
  scope: Scope,
  carry: {
    readonly deploy?: DeployKey | undefined;
    readonly stale?: ReadonlyArray<string> | undefined;
    readonly reservedIpIds?: Array<string> | undefined;
    readonly bootReservedIpIds?: Array<string> | undefined;
    readonly publicIpv4?: boolean | undefined;
    readonly hostKey?: { readonly key: string; readonly trust: "pinned" | "first-use" } | undefined;
  },
): ServerAttributes => {
  const addresses = server.ipAddresses ?? [];
  const ipv4 = addresses.find((a) => a.type === "ipv4" && a.ip)?.ip;
  const ipv6 = addresses.find((a) => a.type === "ipv6" && a.ip)?.ip;
  const id = String(server.id);
  return {
    ...server,
    metadata: withoutOwner(server.metadata),
    id,
    serverId: id,
    name: server.name ?? "",
    status: server.status ?? "unknown",
    serverType: server.serverType ?? "",
    sshKeys: strings(server.sshKeys),
    networkIds: strings(server.networkIds),
    firewallIds: strings(server.firewallIds),
    availabilityZone: scope.availabilityZone!,
    ipv4,
    ipv6,
    sshHost: ipv4 ?? ipv6,
    sshUser: "root",
    privateKey: carry.deploy?.privateKey,
    deployKeySlug: carry.deploy?.slug,
    deployPublicKey: carry.deploy?.publicKey,
    staleDeployKeySlugs:
      carry.stale !== undefined && carry.stale.length > 0 ? [...carry.stale] : undefined,
    reservedIpIds: carry.reservedIpIds,
    bootReservedIpIds:
      carry.bootReservedIpIds !== undefined && carry.bootReservedIpIds.length > 0
        ? [...carry.bootReservedIpIds]
        : undefined,
    publicIpv4: carry.publicIpv4,
    hostPublicKey: carry.hostKey?.key,
    hostKeyTrust: carry.hostKey?.trust,
  };
};

const hostKeyFrom = (attrs: ServerAttributes | undefined) =>
  attrs?.hostPublicKey !== undefined && attrs.hostKeyTrust !== undefined
    ? { key: attrs.hostPublicKey, trust: attrs.hostKeyTrust }
    : undefined;

const deployOf = (attrs: ServerAttributes | undefined): DeployKey | undefined =>
  attrs?.privateKey !== undefined &&
  attrs.deployKeySlug !== undefined &&
  attrs.deployPublicKey !== undefined
    ? { slug: attrs.deployKeySlug, publicKey: attrs.deployPublicKey, privateKey: attrs.privateKey }
    : undefined;

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export const ServerProvider = () =>
  Provider.effect(
    Server,
    Effect.gen(function* () {
      const budget = yield* budgetsFor(TYPE);
      const override = yield* SshReadiness;
      const platform = yield* Effect.context<SshServices>();
      const probe: SshProbe =
        override ?? ((target) => probeSsh(target).pipe(Effect.provideContext(platform)));
      const createMembers = membersOf(Cloud.createServer);

      /** The live server, `undefined` when it is gone (404, `destroyed`, `terminated`). */
      const observe = (id: string, scope: Scope) =>
        Cloud.getServer({ id, availabilityZone: scope.availabilityZone }).pipe(
          Effect.map((server) =>
            server.status !== undefined && GONE.has(server.status) ? undefined : server,
          ),
          Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
        );

      const findByName = (name: string, scope: Scope) =>
        Cloud.listServer.items({ availabilityZone: scope.availabilityZone }).pipe(
          Stream.filter(
            (server) =>
              server.name === name && !(server.status !== undefined && GONE.has(server.status)),
          ),
          Stream.runHead,
          Effect.map((head) => (head._tag === "Some" ? head.value : undefined)),
        );

      /** A live server carrying `marker` (exactly, or any generation of it), except `previous`. */
      const findByMarker = (
        marker: string,
        exact: boolean,
        scope: Scope,
        previous?: ServerAttributes,
      ) =>
        Cloud.listServer.items({ availabilityZone: scope.availabilityZone }).pipe(
          Stream.filter((server) => {
            if (server.status !== undefined && GONE.has(server.status)) return false;
            if (previous !== undefined && String(server.id) === previous.id) return false;
            const found = markerOf(server.metadata);
            return exact ? found === marker : belongsTo(found, marker);
          }),
          Stream.runHead,
          Effect.map((head) => (head._tag === "Some" ? head.value : undefined)),
        );

      /** The server's name: the props', else the recorded one, else a generated one. */
      const nameOf = (id: string, props: ServerProps | undefined, output?: ServerAttributes) =>
        props?.name !== undefined
          ? Effect.succeed(props.name)
          : output?.name
            ? Effect.succeed(output.name)
            : createPhysicalName({ id, maxLength: 63, lowercase: true });

      /** Deploy key slugs of this server generation start with this prefix: the ownership marker. */
      const deployPrefix = (id: string) =>
        Effect.map(
          createPhysicalName({ id, maxLength: 40, lowercase: true }),
          (base) => `${base}-deploy`,
        );

      const ownedBy = (server: Cloud.Server, prefix: string) =>
        strings(server.sshKeys).some((slug) => slug.startsWith(`${prefix}-`));

      const createDeployKey = Effect.fn(function* (id: string, name: string, scope: Scope) {
        const prefix = yield* deployPrefix(id);
        const pair = yield* generateDeployKey;
        const slug = `${prefix}-${randomBytes(3).toString("hex")}`;
        yield* Cloud.createSshKey({
          slug,
          publicKey: pair.publicKey,
          teamId: scope.teamId,
          availabilityZone: scope.availabilityZone,
          metadata: { purpose: "alchemy-deploy", server: name.slice(0, 200) },
        });
        return {
          slug,
          publicKey: pair.publicKey,
          privateKey: Redacted.make(pair.privateKey),
        } satisfies DeployKey;
      });

      /** Delete a deploy key; the API refuses (`SshKeyInUse`) while a server still holds it, so retry briefly. */
      const deleteDeployKey = (slug: string | undefined, scope: Scope) =>
        slug === undefined
          ? Effect.void
          : retryWithin(
              Cloud.deleteSshKey({ slug, availabilityZone: scope.availabilityZone }),
              isTag("SshKeyInUse"),
              budget("deployKeyDelete", DEFAULTS.deployKeyDelete),
            ).pipe(
              Effect.catchTag("NotFound", () => Effect.void),
              Effect.asVoid,
            );

      /**
       * Delete the deploy key of a server that went away out of band. The API
       * refuses (`SshKeyInUse`) while that server's record
       * still holds the key, and a gone server can't be detached from: retried
       * within the `deployKeyDelete` budget. Succeeds with whether the key is
       * gone; still refused after the budget, it is `false` (the caller keeps
       * the slug and tries again later).
       */
      const dropOrphanKey = (slug: string, serverId: string, scope: Scope) =>
        Cloud.detachSshKey({
          slug,
          serverIds: [serverId],
          availabilityZone: scope.availabilityZone,
        }).pipe(
          Effect.ignore,
          Effect.andThen(
            retryWithin(
              Cloud.deleteSshKey({ slug, availabilityZone: scope.availabilityZone }),
              isTag("SshKeyInUse"),
              budget("deployKeyDelete", DEFAULTS.deployKeyDelete),
            ),
          ),
          Effect.as(true),
          Effect.catchTag("NotFound", () => Effect.succeed(true)),
          Effect.catchIf(isTag("SshKeyInUse"), (error) =>
            Effect.as(
              Effect.logWarning(
                `${TYPE}: deploy key '${slug}' of server ${serverId} (deleted out of band) is still held by the destroyed server (${error._tag}); it is retried on the next deploy and on destroy`,
              ),
              false,
            ),
          ),
        );

      /** Retry the stale keys (one round each); what is still refused. */
      const retryStale = (stale: ReadonlyArray<string> | undefined, scope: Scope) =>
        Effect.filter(stale ?? [], (slug) =>
          Cloud.deleteSshKey({ slug, availabilityZone: scope.availabilityZone }).pipe(
            Effect.as(false),
            Effect.catchTag("NotFound", () => Effect.succeed(false)),
            Effect.catchIf(isTag("SshKeyInUse"), () => Effect.succeed(true)),
          ),
        );

      const waitUntil = (
        id: string,
        scope: Scope,
        phase: string,
        policy: {
          until: (server: Cloud.Server | undefined) => boolean;
          failWhen?: (server: Cloud.Server) => boolean;
        },
        window: WaitBudget,
      ) => waitFor(observe(id, scope), { ...policy, ...window }, { resourceType: TYPE, phase });

      /** Until the server runs; fails on a status a create never recovers from or when it disappears. */
      const waitRunning = (id: string, scope: Scope, phase: string, window: WaitBudget) =>
        waitUntil(
          id,
          scope,
          phase,
          {
            until: (s) => s === undefined || s.status === "running",
            failWhen: (s) => s.status !== undefined && CREATE_FAILED.has(s.status),
          },
          window,
        ).pipe(
          Effect.flatMap((server) =>
            server === undefined
              ? Effect.fail(
                  new WaitFailed({
                    message: `${TYPE}: ${phase}: the server disappeared`,
                    resourceType: TYPE,
                    phase,
                    last: undefined,
                  }),
                )
              : Effect.succeed(server),
          ),
        );

      /**
       * SSH works: log in as root with the deploy key, retried within the `ssh`
       * budget, verifying `hostKey` when one is known (a pinned key is refused
       * until the bootstrap has installed it: retried too). Resolves to the
       * host key now known: the given one, or the one learned on this first use.
       */
      const waitSsh = (
        server: Cloud.Server,
        scope: Scope,
        deploy: DeployKey,
        hostKey: { readonly key: string; readonly trust: "pinned" | "first-use" } | undefined,
      ) =>
        Effect.gen(function* () {
          const host = toAttrs(server, scope, {}).sshHost;
          if (host === undefined) return hostKey;
          const window = budget("ssh", DEFAULTS.ssh);
          const learned = yield* probe({
            host,
            privateKey: deploy.privateKey,
            user: "root",
            hostKey: hostKey?.key,
          }).pipe(
            Effect.retry({
              schedule: Schedule.spaced(Duration.fromInputUnsafe(window.interval)),
              times: attempts(window),
            }),
            Effect.mapError(
              (error) =>
                new WaitTimeout({
                  message: `${TYPE}: ssh root@${host} did not succeed within ${Duration.format(Duration.fromInputUnsafe(window.timeout))}: ${error.message}`,
                  resourceType: TYPE,
                  phase: "ssh",
                  last: error.message,
                }),
            ),
          );
          if (hostKey !== undefined) return hostKey;
          return typeof learned === "string"
            ? { key: learned, trust: "first-use" as const }
            : undefined;
        });

      /**
       * Sync one list attachment: add what is wanted and missing (adds
       * first), remove what was listed before and is no longer wanted. A
       * `FirewallLimitReached` / `LimitReached` add (one firewall per server)
       * removes first, retries, and adds the removed items back when it still
       * fails. A 404 on a remove is done; an add refused as already done
       * (`AlreadyAttached` for a firewall, `IpAlreadyAssigned` for a reserved
       * IP; a bare `Conflict` for networks and SSH keys, whose docs name no
       * code) is done when the item is there.
       */
      const syncSet = Effect.fn(function* (input: {
        readonly field: "networkIds" | "firewallIds" | "sshKeys";
        readonly serverId: string;
        readonly scope: Scope;
        readonly live: ReadonlyArray<string>;
        readonly want: ReadonlyArray<string>;
        readonly before: ReadonlyArray<string>;
        readonly add: (item: string) => Effect.Effect<unknown, AddError, any>;
        readonly remove: (item: string) => Effect.Effect<unknown, RemoveError, any>;
        readonly readBack: boolean;
        /** Whether `item` is attached here now (default: listed in the server's `field`). */
        readonly isAttached?: (item: string) => Effect.Effect<boolean, never, any>;
      }) {
        const adds = input.want.filter((item) => !input.live.includes(item));
        const removes = input.before.filter(
          (item) => !input.want.includes(item) && input.live.includes(item),
        );
        if (adds.length === 0 && removes.length === 0) return false;
        const remove = (item: string) =>
          input.remove(item).pipe(Effect.catchTag("NotFound", () => Effect.void));
        const listed = (item: string) =>
          input.isAttached !== undefined
            ? input.isAttached(item)
            : observe(input.serverId, input.scope).pipe(
                Effect.map((server) => strings(server?.[input.field]).includes(item)),
              );
        let removed = false;
        for (const item of adds) {
          yield* input.add(item).pipe(
            Effect.catchTag(["AlreadyAttached", "IpAlreadyAssigned", "Conflict"], (error) =>
              Effect.flatMap(listed(item), (there) => (there ? Effect.void : Effect.fail(error))),
            ),
            Effect.catchTag(["FirewallLimitReached", "LimitReached"], (error) =>
              removes.length === 0 || removed
                ? Effect.fail(error)
                : Effect.gen(function* () {
                    for (const old of removes) yield* remove(old);
                    removed = true;
                    yield* input
                      .add(item)
                      .pipe(
                        Effect.tapError(() =>
                          Effect.forEach(removes, (old) => input.add(old).pipe(Effect.ignore)),
                        ),
                      );
                  }),
            ),
          );
        }
        if (!removed) for (const item of removes) yield* remove(item);
        if (input.readBack) {
          yield* waitUntil(
            input.serverId,
            input.scope,
            input.field,
            {
              until: (server) => {
                const now = strings(server?.[input.field]);
                return (
                  adds.every((item) => now.includes(item)) &&
                  removes.every((item) => !now.includes(item))
                );
              },
            },
            budget("attach", DEFAULTS.attach),
          );
        }
        return true;
      });

      /** Delete a server: detach every key, delete, wait until gone. */
      const destroy = Effect.fn(function* (id: string, scope: Scope) {
        const live = yield* observe(id, scope);
        if (live === undefined) return false;
        const keys = strings(live.sshKeys);
        const detached: Array<string> = [];
        for (const slug of keys) {
          const ok = yield* Cloud.detachSshKey({
            slug,
            serverIds: [id],
            availabilityZone: scope.availabilityZone,
          }).pipe(
            Effect.as(true),
            // A detach the API refuses is skipped (catalog delete precondition): the codes
            // detach_ssh_key documents, and the bare statuses for anything else.
            Effect.catchTag(
              [
                "NotFound",
                "KubernetesManaged",
                "ServerNotRunning",
                "TeamRequired",
                "ValidationFailed",
                "Conflict",
                "UnprocessableEntity",
              ],
              () => Effect.succeed(false),
            ),
          );
          if (ok) detached.push(slug);
        }
        if (detached.length > 0) {
          yield* waitUntil(
            id,
            scope,
            "release ssh keys",
            {
              until: (server) =>
                server === undefined ||
                !strings(server.sshKeys).some((slug) => detached.includes(slug)),
            },
            budget("releaseKeys", DEFAULTS.releaseKeys),
          ).pipe(Effect.catchTag("WaitTimeout", () => Effect.void));
        }
        yield* Cloud.deleteServer({ id, availabilityZone: scope.availabilityZone }).pipe(
          Effect.catchTag("NotFound", () => Effect.void),
          // Refused: give the keys back, then fail.
          Effect.tapError(() =>
            Effect.forEach(detached, (slug) =>
              Cloud.attachSshKey({
                slug,
                serverIds: [id],
                availabilityZone: scope.availabilityZone,
              }).pipe(Effect.ignore),
            ),
          ),
        );
        yield* waitUntil(
          id,
          scope,
          "delete",
          { until: (server) => server === undefined },
          budget("delete", DEFAULTS.delete),
        );
        return true;
      });

      return {
        stables: [
          "id",
          "serverId",
          "teamId",
          "availabilityZone",
          "createdAt",
          "image",
          "privateKey",
          "deployKeySlug",
          "deployPublicKey",
          "sshUser",
          "publicIpv4",
        ],

        diff: Effect.fn(function* ({ news, olds, output }) {
          if (!isResolved(news)) {
            // A replacing prop that points at a resource created or replaced in this deploy
            // (a new PlacementGroup's id) is a new value: replace. Returning `undefined` would
            // make the engine plan an update, and the server would silently keep the old one
            // (finding Y1; AGENTS.md "Unresolved props at plan time").
            const pending = news as Record<string, unknown>;
            for (const key of [...REPLACE_FIELDS, "teamId", "availabilityZone", "bootstrap"]) {
              if (!isResolved(pending[key] as never)) {
                return { action: "replace", deleteFirst: false } as const;
              }
            }
            return undefined;
          }
          const next = news as ServerProps;
          const prev = (olds ?? {}) as ServerProps;
          const deleteFirst =
            (next.name !== undefined && next.name === (prev.name ?? output?.name)) ||
            strings(next.reservedIpIds).some((ip) => strings(prev.reservedIpIds).includes(ip));
          const replace = { action: "replace", deleteFirst } as const;
          for (const key of ["teamId", "availabilityZone"] as const) {
            if (next[key] !== undefined && next[key] !== (prev[key] ?? output?.[key])) {
              return replace;
            }
          }
          if ((next.bootstrap !== false) !== (prev.bootstrap !== false)) return replace;
          for (const key of REPLACE_FIELDS) {
            // Writing out what the API filled in (`nestedVirtualization: false`) is no change.
            const filled = (output as Record<string, unknown> | undefined)?.[key];
            const before = prev[key] ?? (next[key] === undefined ? undefined : filled);
            if (!same(next[key], before)) return replace;
          }
          // A boot address can't be unassigned: dropping one needs a new server (Y3).
          const boot = output?.bootReservedIpIds ?? [];
          if (boot.some((ip) => !strings(next.reservedIpIds).includes(ip))) return replace;
          return same(next, prev) ? ({ action: "noop" } as const) : ({ action: "update" } as const);
        }),

        read: Effect.fn(function* ({ id, fqn, olds, output, previous }) {
          const props = olds as ServerProps | undefined;
          const scope = yield* resolveScope(true, TYPE, props as never, output);
          const carry = {
            reservedIpIds: props?.reservedIpIds ?? output?.reservedIpIds,
            publicIpv4: props?.publicIpv4 ?? output?.publicIpv4,
          };
          if (output !== undefined) {
            const live = yield* observe(output.id, scope);
            return live === undefined
              ? undefined
              : toAttrs(live, scope, {
                  ...carry,
                  deploy: deployOf(output),
                  // What only state knows survives a refresh (drift repair, Y13).
                  stale: output.staleDeployKeySlugs,
                  bootReservedIpIds: output.bootReservedIpIds,
                  hostKey: hostKeyFrom(output),
                });
          }
          if (props === undefined) return undefined;
          // No state: a server this logical id created (its marker), ours whatever its name.
          const mine = yield* findByMarker(yield* ownerOf(fqn), false, scope, previous);
          if (mine !== undefined) return toAttrs(mine, scope, carry);
          // Else a server with this name may exist (an interrupted
          // create of this generation, or one to adopt).
          const name = yield* nameOf(id, props);
          const found = yield* findByName(name, scope);
          if (found === undefined) return undefined;
          if (previous !== undefined && String(found.id) === previous.id) return undefined;
          const attrs = toAttrs(found, scope, carry);
          return ownedBy(found, yield* deployPrefix(id)) ? attrs : Unowned(attrs);
        }),

        reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, olds, output }) {
          const props = news as ServerProps;
          // This generation's ownership marker, merged into `metadata` on every write.
          const marker = generationOf(yield* ownerOf(fqn), instanceId);
          const previous = olds as ServerProps | undefined;
          const scope = yield* resolveScope(true, TYPE, props as never, output);
          const bootstrap = props.bootstrap !== false;
          const name = yield* nameOf(id, props, output);
          const carry: {
            reservedIpIds: Array<string> | undefined;
            bootReservedIpIds: Array<string> | undefined;
            publicIpv4: boolean | undefined;
            hostKey: { readonly key: string; readonly trust: "pinned" | "first-use" } | undefined;
          } = {
            reservedIpIds: props.reservedIpIds,
            bootReservedIpIds: output?.bootReservedIpIds,
            publicIpv4: props.publicIpv4 ?? output?.publicIpv4,
            hostKey: hostKeyFrom(output),
          };
          let deploy = deployOf(output);
          // Whether the server (re)booted or got a new key in this deploy: then SSH is proven.
          let fresh = false;
          // Deploy keys of earlier, out-of-band-deleted servers still waiting to be deleted.
          const stale: Array<string> = [...(yield* retryStale(output?.staleDeployKeySlugs, scope))];

          // Observe — `output` is a cache of the identity, never proof it exists.
          let live: Cloud.Server | undefined =
            output !== undefined ? yield* observe(output.id, scope) : undefined;
          if (live === undefined && output === undefined) {
            // An interrupted create of this generation left a server behind: take it back
            // (found by its marker, or by its name and deploy key).
            const byName = yield* findByName(name, scope);
            const found =
              (yield* findByMarker(marker, true, scope)) ??
              (byName !== undefined && ownedBy(byName, yield* deployPrefix(id))
                ? byName
                : undefined);
            if (found !== undefined) {
              live = yield* waitRunning(
                String(found.id),
                scope,
                "create",
                budget("create", DEFAULTS.create),
              );
            }
          }

          // Ensure — create when missing.
          if (live === undefined) {
            // Our own bootstrap installs a host key generated here: the first login is
            // already verified. Your own userData can't carry it: trust on first use.
            const ownDocument = (revealText(props.userData) ?? "").trim() !== "";
            const hostKey = bootstrap && !ownDocument ? yield* generateHostKey : undefined;
            carry.hostKey =
              hostKey !== undefined
                ? { key: hostKeyOfLine(hostKey.publicKey), trust: "pinned" }
                : undefined;
            const userData = composeUserData(props.userData, bootstrap, hostKey);
            const bytes = userData === undefined ? 0 : Buffer.byteLength(userData, "utf8");
            if (bytes > MAX_USER_DATA_BYTES) {
              return yield* new ServerUserDataTooLarge({
                message: `${TYPE} '${id}': user data is ${bytes} bytes, over the ${MAX_USER_DATA_BYTES}-byte limit`,
                bytes,
                limit: MAX_USER_DATA_BYTES,
              });
            }
            if (output?.deployKeySlug !== undefined) {
              // The recorded server was deleted out of band: drop its deploy key, or keep
              // its slug to retry while the destroyed server still holds it.
              if (!(yield* dropOrphanKey(output.deployKeySlug, output.id, scope))) {
                stale.push(output.deployKeySlug);
              }
            }
            deploy = bootstrap ? yield* createDeployKey(id, name, scope) : undefined;
            const body = {
              ...pick(props as unknown as Record<string, unknown>, createMembers),
              teamId: scope.teamId,
              availabilityZone: scope.availabilityZone,
              name,
              metadata: withOwner(props.metadata, marker),
              sshKeys: [...strings(props.sshKeys), ...(deploy ? [deploy.slug] : [])],
              userData,
            } as Cloud.CreateServerRequest;
            const created = yield* retryWithin(
              Cloud.createServer(body),
              // A reserved IP freed by a delete stays attached until that delete finishes.
              (error) =>
                error._tag === "ValidationFailed" &&
                strings(props.reservedIpIds).length > 0 &&
                rejectedFields(error).includes("reserved_ip_ids"),
              budget("reservedIp", DEFAULTS.reservedIp),
            ).pipe(Effect.tapError(() => deleteDeployKey(deploy?.slug, scope).pipe(Effect.ignore)));
            const serverId = String(created.id);
            carry.bootReservedIpIds = strings(props.reservedIpIds);
            live = yield* waitRunning(
              serverId,
              scope,
              "create",
              budget("create", DEFAULTS.create),
            ).pipe(
              // A server that failed to boot is useless: delete it (and its key), then fail.
              Effect.tapErrorTag("WaitFailed", () =>
                destroy(serverId, scope).pipe(
                  Effect.andThen(deleteDeployKey(deploy?.slug, scope)),
                  Effect.ignore,
                ),
              ),
            );
            fresh = true;
          } else {
            const serverId = String(live.id);
            // Deploy key: install a new one when it was lost (adoption, an interrupted create).
            if (
              bootstrap &&
              (deploy === undefined || !strings(live.sshKeys).includes(deploy.slug))
            ) {
              // Earlier deploy keys of this generation whose private half is lost.
              const prefix = yield* deployPrefix(id);
              const ours = strings(live.sshKeys).filter((slug) => slug.startsWith(`${prefix}-`));
              deploy = yield* createDeployKey(id, name, scope);
              const key = deploy;
              yield* Cloud.attachSshKey({
                slug: key.slug,
                serverIds: [serverId],
                availabilityZone: scope.availabilityZone,
              }).pipe(Effect.tapError(() => deleteDeployKey(key.slug, scope).pipe(Effect.ignore)));
              for (const old of ours) {
                yield* Cloud.detachSshKey({
                  slug: old,
                  serverIds: [serverId],
                  availabilityZone: scope.availabilityZone,
                }).pipe(Effect.ignore);
                yield* deleteDeployKey(old, scope).pipe(Effect.ignore);
              }
              live = (yield* observe(serverId, scope)) ?? live;
              fresh = true;
            }

            // Update — only what differs from the live server.
            const delta: Record<string, unknown> = {};
            const wanted: Record<string, unknown> = {
              ...(props as unknown as Record<string, unknown>),
              name,
              // The marker with the user's metadata (an update replaces all of it); no metadata
              // in the config keeps what the server has.
              metadata: withOwner(props.metadata ?? live.metadata, marker),
            };
            const observed = live as unknown as Record<string, unknown>;
            for (const key of UPDATE_FIELDS) {
              const want = wanted[key];
              if (want === undefined) continue;
              if (!same(want, observed[key])) delta[key] = want;
            }
            if (Object.keys(delta).length > 0) {
              yield* Cloud.updateServer({
                id: serverId,
                availabilityZone: scope.availabilityZone,
                ...delta,
              });
            }

            // Rescale — then wait until the server is back in its status with the new type.
            if (props.serverType !== live.serverType) {
              const before = live.status;
              yield* Cloud.rescaleServer({
                id: serverId,
                serverType: props.serverType,
                availabilityZone: scope.availabilityZone,
              });
              live = yield* waitUntil(
                serverId,
                scope,
                "serverType",
                {
                  until: (s) =>
                    s === undefined || (s.status === before && s.serverType === props.serverType),
                  // Right after the call the server still answers `running` with the old
                  // type: only a settled status after the rescale started is a failure (Y7).
                  failWhen: afterAction(
                    (s: Cloud.Server) => s.status !== undefined && RESCALE_FAILED.has(s.status),
                    (s: Cloud.Server) => s.status !== before || s.serverType === props.serverType,
                  ),
                },
                budget("rescale", DEFAULTS.rescale),
              );
              if (live === undefined) {
                return yield* new WaitFailed({
                  message: `${TYPE}: rescale: the server disappeared`,
                  resourceType: TYPE,
                  phase: "serverType",
                  last: undefined,
                });
              }
              fresh = true;
            }

            // Attachments.
            const az = scope.availabilityZone;
            let changed = false;
            if (props.networkIds !== undefined) {
              changed =
                (yield* syncSet({
                  field: "networkIds",
                  serverId,
                  scope,
                  live: strings(live.networkIds),
                  want: strings(props.networkIds),
                  before: strings(previous?.networkIds),
                  add: (item) => Cloud.attachNetwork({ id: item, serverId, availabilityZone: az }),
                  remove: (item) =>
                    Cloud.detachNetwork({ id: item, serverId, availabilityZone: az }),
                  readBack: true,
                })) || changed;
            }
            if (props.firewallIds !== undefined) {
              changed =
                (yield* syncSet({
                  field: "firewallIds",
                  serverId,
                  scope,
                  live: strings(live.firewallIds),
                  want: strings(props.firewallIds),
                  before: strings(previous?.firewallIds),
                  add: (item) => Cloud.attachFirewall({ id: item, serverId, availabilityZone: az }),
                  remove: (item) =>
                    Cloud.detachFirewall({ id: item, serverId, availabilityZone: az }),
                  readBack: true,
                })) || changed;
            }
            changed =
              (yield* syncSet({
                field: "sshKeys",
                serverId,
                scope,
                live: strings(live.sshKeys),
                want: [...strings(props.sshKeys), ...(deploy ? [deploy.slug] : [])],
                before: strings(previous?.sshKeys),
                add: (item) =>
                  Cloud.attachSshKey({ slug: item, serverIds: [serverId], availabilityZone: az }),
                remove: (item) =>
                  Cloud.detachSshKey({ slug: item, serverIds: [serverId], availabilityZone: az }),
                readBack: true,
              })) || changed;
            if (props.reservedIpIds !== undefined) {
              // Never returned by the API: diff against what this stack assigned before. The
              // boot addresses are never unassigned (the diff replaces instead).
              const boot = carry.bootReservedIpIds ?? [];
              const assigned = strings(previous?.reservedIpIds ?? output?.reservedIpIds);
              changed =
                (yield* syncSet({
                  field: "sshKeys",
                  serverId,
                  scope,
                  live: assigned,
                  want: strings(props.reservedIpIds),
                  before: assigned.filter((ip) => !boot.includes(ip)),
                  add: (item) =>
                    Cloud.assignReservedIp({ id: item, serverId, availabilityZone: az }),
                  remove: (item) => Cloud.unassignReservedIp({ id: item, availabilityZone: az }),
                  readBack: false,
                  // The reserved IP names its server (the server's own lists don't carry it).
                  isAttached: (item) =>
                    Cloud.getReservedIp({ id: item, availabilityZone: az }).pipe(
                      Effect.map((ip) => ip.serverId === serverId),
                      // Unreadable: not shown to be here, so the add's own error stands.
                      Effect.catch(() => Effect.succeed(false)),
                    ),
                })) || changed;
            }
            if (changed || Object.keys(delta).length > 0) {
              live = (yield* observe(serverId, scope)) ?? live;
            }
          }

          // Ready means SSH works, not only `status: running` (and the host key is known).
          if (fresh && bootstrap && deploy !== undefined) {
            carry.hostKey = yield* waitSsh(live, scope, deploy, carry.hostKey);
          }
          return toAttrs(live, scope, { ...carry, deploy: bootstrap ? deploy : undefined, stale });
        }),

        delete: Effect.fn(function* ({ olds, output }) {
          const scope = yield* resolveScope(true, TYPE, olds as never, output);
          const existed = yield* destroy(output.id, scope);
          // `destroy` detached the key from a live server; one gone out of band may still hold it.
          const left: Array<string> = [];
          if (output.deployKeySlug !== undefined) {
            if (existed) yield* deleteDeployKey(output.deployKeySlug, scope);
            else if (!(yield* dropOrphanKey(output.deployKeySlug, output.id, scope))) {
              left.push(output.deployKeySlug);
            }
          }
          for (const slug of output.staleDeployKeySlugs ?? []) {
            if (!(yield* dropOrphanKey(slug, output.id, scope))) left.push(slug);
          }
          if (left.length > 0) {
            // Fail, so the state row stays and the next destroy retries: never leave a key behind.
            return yield* new ServerDeployKeysHeld({
              message: `${TYPE}: deploy keys ${left.join(", ")} are still held by destroyed servers; run destroy again later`,
              slugs: left,
            });
          }
        }),

        list: () =>
          Effect.gen(function* () {
            const scope = yield* resolveScope(true, TYPE, undefined, undefined);
            const servers = yield* Stream.runCollect(
              Cloud.listServer.items({ availabilityZone: scope.availabilityZone }),
            );
            return (
              Array.from(servers)
                .filter((server) => !(server.status !== undefined && GONE.has(server.status)))
                // Only servers some Alchemy stack created (this backs nuke).
                .filter((server) => isAlchemyOwned(server.metadata))
                .map((server) => toAttrs(server, scope, {}))
            );
          }),

        lookup: Effect.fn(function* (lookup: ServerLookup) {
          const scope = yield* resolveScope(true, TYPE, lookup as never, undefined);
          const found =
            lookup.id !== undefined
              ? yield* observe(lookup.id, scope)
              : lookup.name !== undefined
                ? yield* findByName(lookup.name, scope)
                : undefined;
          return found === undefined ? undefined : toAttrs(found, scope, {});
        }),
      };
    }),
  );
