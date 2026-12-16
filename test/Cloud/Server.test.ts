/**
 * `Cloud.Server` offline. Servers cost money, so this file never runs live:
 * the one live server lives in `test/Cloud/live/SharedServer.live.test.ts`.
 *
 * The mock's addresses are not real, so the SSH readiness probe is replaced
 * with a recording fake (`SshReadiness`), and every wait polls every few
 * milliseconds (`WaitBudgets`).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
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

/** Every SSH readiness probe the provider ran, in order. */
const probes: Array<BetterStack.Cloud.SshTarget> = [];
/** Hosts whose next N probes fail (SSH not up yet). */
const refuse = new Map<string, number>();
/** The next N probes of any host fail (set only by tests that run alone). */
let refuseNext = 0;
const fakeProbe: BetterStack.Cloud.SshProbe = (target) =>
  Effect.suspend(() => {
    probes.push(target);
    if (refuseNext > 0) {
      refuseNext -= 1;
      return Effect.fail(new BetterStack.Cloud.SshError({ message: "connection refused" }));
    }
    const left = refuse.get(target.host) ?? 0;
    if (left > 0) {
      refuse.set(target.host, left - 1);
      return Effect.fail(new BetterStack.Cloud.SshError({ message: "connection refused" }));
    }
    // Like the real probe: a pinned key is verified; without one, the key shown is learned.
    return Effect.succeed(target.hostKey === undefined ? LEARNED_HOST_KEY : target.hostKey);
  });

/** The host key the fake probe "learns" from a server whose key was not pinned. */
const LEARNED_HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEF0uIiLF54lpavoiG7O95cChLJ80vbi0Nh08Kf3+G/a";

const offline = (budgets: WaitBudgets) =>
  providers().pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WaitBudgets, budgets),
        Layer.succeed(BetterStack.Cloud.SshReadiness, fakeProbe),
      ),
    ),
  );

const FAST: WaitBudgets = {
  // Waits that succeed end at the first matching read; a generous timeout costs nothing
  // there and keeps creates from timing out under suite load.
  "*": { timeout: "30 seconds", interval: "5 millis" },
  // A deploy key the API refuses to delete (`SshKeyInUse`) is the expected outcome in some
  // tests: give up within a fraction of a second, never seconds of real time.
  "BetterStack.Cloud.Server:deployKeyDelete": { timeout: "60 millis", interval: "10 millis" },
  // A login that keeps failing gives up after ~60 attempts.
  "BetterStack.Cloud.Server:ssh": { timeout: "300 millis", interval: "5 millis" },
};
const { test } = Test.make({ providers: offline(FAST) });
const adopting = Test.make({ providers: offline(FAST), adopt: true });
/** A create budget far below the mock's provisioning time: the create wait times out. */
const impatient = Test.make({
  providers: offline({
    ...FAST,
    "BetterStack.Cloud.Server:create": { timeout: "40 millis", interval: "10 millis" },
  }),
});

const options = { tags: ["provider:betterstack:cloud", "unit"], timeout: 60_000 };
/** Tests that steer the mock's shared knobs or inject failures run alone. */
const alone = { ...options, exclusive: true };
const run = test.provider.skipIf(mode !== "offline");

const team = { teamId: "t1" };
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKTuL0S2HntAcPP0bkwM17XWpQq5Wmj1zdOoArNW49KI alchemy-test-1";

const getServer = (id: string) =>
  sdk(Cloud.getServer({ id })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));
/** Gone = 404, or still answering `destroyed`/`terminated`. */
const isGone = (id: string) =>
  Effect.map(
    getServer(id),
    (s) => s === undefined || s.status === "destroyed" || s.status === "terminated",
  );
/** Create a key out of band; a retried test finds it already there. */
const createKey = (slug: string) =>
  sdk(Cloud.createSshKey({ ...team, slug, publicKey: KEY })).pipe(
    Effect.catchTag("ValidationFailed", () => Effect.void),
  );
const getKey = (slug: string) =>
  sdk(Cloud.getSshKey({ slug })).pipe(Effect.catchTag("NotFound", () => Effect.undefined));
const writes = () => mock.requests().filter((r) => r.method !== "GET");
const opsSince = (mark: number) =>
  mock.requests({ since: mark } as never).map((r) => r.operationId ?? "");

/** Servers boot over a few polls, as live (offline tests poll every few ms). */
const slowBoot = () => mock.setPolls({ create_server: 10, rescale_server: 2 });

/** The create request of the server named `serverName`. */
const createBody = (serverName: string) =>
  mock
    .requests()
    .filter(
      (r) =>
        r.operationId === "create_server" && (r.body as { name?: string })?.name === serverName,
    )
    .at(-1)?.body as Record<string, unknown> | undefined;

run(
  "create waits until running and SSH works, no-op, list, lookup and delete",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      slowBoot();
      const serverName = name("server-basic");
      const server = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          name: serverName,
          serverType: "AM1",
          image: "ubuntu-26-04",
        }),
      );
      // The contract the Service agent builds on.
      expect(server.id).toEqual(expect.any(String));
      expect(server.serverId).toEqual(server.id);
      expect(server.status).toEqual("running");
      expect(server.serverType).toEqual("AM1");
      expect(server.sshUser).toEqual("root");
      expect(server.ipv4).toMatch(/^203\.0\.113\./);
      expect(server.ipv6).toMatch(/^2001:db8::/);
      expect(server.sshHost).toEqual(server.ipv4);
      expect(server.deployKeySlug).toEqual(expect.stringMatching(/-deploy-/));
      expect(Redacted.isRedacted(server.privateKey)).toBe(true);
      expect(Redacted.value(server.privateKey!)).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/);
      expect(server.deployPublicKey).toMatch(/^ssh-ed25519 /);
      expect(server.sshKeys).toEqual([server.deployKeySlug]);

      // Out of band: the server runs and holds the deploy key; the key is registered.
      const live = yield* getServer(server.id);
      expect(live?.status).toEqual("running");
      expect(live?.name).toEqual(serverName);
      expect(live?.sshKeys).toEqual([server.deployKeySlug]);
      expect((yield* getKey(server.deployKeySlug!))?.publicKey).toEqual(server.deployPublicKey);
      // The create polled past `starting` (10 in-progress reads), then probed SSH with the deploy key.
      expect(createBody(serverName)).toMatchObject({
        name: serverName,
        server_type: "AM1",
        image: "ubuntu-26-04",
        ssh_keys: [server.deployKeySlug],
      });
      expect(String(createBody(serverName)?.user_data)).toMatch(/^#!\/bin\/bash/);
      const polls = mock
        .requests()
        .filter((r) => r.operationId === "get_server" && r.path.endsWith(`/${server.id}`));
      expect(polls.length).toBeGreaterThanOrEqual(11);
      const probe = probes.find((p) => p.host === server.sshHost);
      expect(probe?.user).toEqual("root");
      expect(Redacted.value(probe!.privateKey)).toEqual(Redacted.value(server.privateKey!));

      // No-op redeploy: zero writes.
      const before = writes().length;
      yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          name: serverName,
          serverType: "AM1",
          image: "ubuntu-26-04",
        }),
      );
      expect(writes().length).toEqual(before);

      // list and lookup (by id and by name)
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Server);
      expect((yield* provider.list()).map((s) => s.id)).toContain(server.id);
      expect((yield* provider.lookup!({ id: server.id }))?.name).toEqual(serverName);
      const byName = yield* provider.lookup!({ name: serverName });
      expect(byName?.id).toEqual(server.id);
      // A looked-up server has no deploy key.
      expect(byName?.privateKey).toBeUndefined();

      // Delete: keys detached first, then the server, then the deploy key.
      const mark = mock.mark();
      yield* stack.destroy();
      const ops = opsSince(mark).filter((op) => op !== "get_server");
      expect(ops).toEqual(["detach_ssh_key", "delete_server", "delete_ssh_key"]);
      expect(yield* isGone(server.id)).toBe(true);
      expect(yield* getKey(server.deployKeySlug!)).toBeUndefined();
    }),
  options,
);

run(
  "the smallest server: a generated name",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          serverType: "AM1",
          image: "ubuntu-26-04",
        }),
      );
      expect(server.name).toMatch(/^[a-z0-9-]+$/);
      expect(server.name.length).toBeLessThanOrEqual(63);
      yield* stack.destroy();
      expect(yield* isGone(server.id)).toBe(true);
    }),
  options,
);

run(
  "in place: rename, tags, rescale, networks, firewalls, SSH keys and reserved IPs, with no-op redeploys between",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      slowBoot();
      const network = String(
        (yield* sdk(
          Cloud.createNetwork({
            ...team,
            name: name("server-net"),
            ipPrefix: "10.72.0.0",
            ipPrefixLength: 24,
          }),
        )).id,
      );
      const firewall = String(
        (yield* sdk(Cloud.createFirewall({ ...team, name: name("server-fw-a") }))).id,
      );
      const firewall2 = String(
        (yield* sdk(Cloud.createFirewall({ ...team, name: name("server-fw-b") }))).id,
      );
      const opsKey = name("server-ops-key");
      yield* createKey(opsKey);
      const ip = String((yield* sdk(Cloud.createReservedIp({ ...team, type: "ipv4" }))).id);

      const base = { ...team, name: name("server-inplace"), image: "ubuntu-26-04" };
      const deploy = (props: Partial<BetterStack.Cloud.ServerProps>) =>
        stack.deploy(BetterStack.Cloud.Server("web", { ...base, serverType: "AM1", ...props }));
      /** Deploy twice: the second, unchanged, must write nothing. */
      const step = (props: Partial<BetterStack.Cloud.ServerProps>) =>
        Effect.gen(function* () {
          const mark = mock.mark();
          const attrs = yield* deploy(props);
          const ops = opsSince(mark).filter((op) => op !== "get_server" && op !== "list_server");
          const before = writes().length;
          yield* deploy(props);
          expect(writes().length).toEqual(before);
          return { attrs, ops };
        });

      const created = yield* deploy({});
      expect(created.sshHost).toEqual(expect.any(String));
      const id = created.id;

      // Rename and tags: one update.
      const renamed = yield* step({ name: name("server-inplace-2"), metadata: { role: "web" } });
      expect(renamed.ops).toEqual(["update_server"]);
      expect(renamed.attrs.id).toEqual(id);
      expect((yield* getServer(id))?.name).toEqual(name("server-inplace-2"));
      expect(withoutOwner((yield* getServer(id))?.metadata)).toEqual({ role: "web" });
      const named = { name: name("server-inplace-2"), metadata: { role: "web" } };

      // The AI Engineer's access: one update, off and on.
      const closed = yield* step({ ...named, aiEngineerAccess: false });
      expect(closed.ops).toEqual(["update_server"]);
      expect((yield* getServer(id))?.aiEngineerAccess).toEqual(false);
      expect((yield* step({ ...named, aiEngineerAccess: true })).attrs.id).toEqual(id);

      // Rescale: rescale_server, then a wait until running with the new type; SSH proven again.
      const probesBefore = probes.length;
      const rescaled = yield* step({ ...named, serverType: "AM2" });
      expect(rescaled.ops).toEqual(["rescale_server"]);
      expect(rescaled.attrs.id).toEqual(id);
      expect(rescaled.attrs.serverType).toEqual("AM2");
      expect(rescaled.attrs.status).toEqual("running");
      expect((yield* getServer(id))?.serverType).toEqual("AM2");
      expect(probes.slice(probesBefore).some((p) => p.host === created.sshHost)).toBe(true);
      const big = { ...named, serverType: "AM2" };

      // Network attach, then detach.
      const withNet = yield* step({ ...big, networkIds: [network] });
      expect(withNet.ops).toEqual(["attach_network"]);
      expect((yield* getServer(id))?.networkIds).toEqual([network]);
      const noNet = yield* step({ ...big, networkIds: [] });
      expect(noNet.ops).toEqual(["detach_network"]);
      expect((yield* getServer(id))?.networkIds).toEqual([]);

      // Firewall attach, swap (adds before removes), detach.
      const withFw = yield* step({ ...big, firewallIds: [firewall] });
      expect(withFw.ops).toEqual(["attach_firewall"]);
      expect((yield* getServer(id))?.firewallIds).toEqual([firewall]);
      const swapped = yield* step({ ...big, firewallIds: [firewall2] });
      // A server carries one firewall: the attach is refused (409
      // `firewall_limit_reached`), so the old one is detached and the new one attached.
      expect(swapped.ops).toEqual(["attach_firewall", "detach_firewall", "attach_firewall"]);
      expect((yield* getServer(id))?.firewallIds).toEqual([firewall2]);
      const noFw = yield* step({ ...big, firewallIds: [] });
      expect(noFw.ops).toEqual(["detach_firewall"]);
      expect((yield* getServer(id))?.firewallIds).toEqual([]);

      // SSH key attach, then detach; the deploy key stays.
      const withKey = yield* step({ ...big, sshKeys: [opsKey] });
      expect(withKey.ops).toEqual(["attach_ssh_key"]);
      expect([...((yield* getServer(id))?.sshKeys ?? [])].sort()).toEqual(
        [opsKey, created.deployKeySlug!].sort(),
      );
      const noKey = yield* step({ ...big, sshKeys: [] });
      expect(noKey.ops).toEqual(["detach_ssh_key"]);
      expect((yield* getServer(id))?.sshKeys).toEqual([created.deployKeySlug]);

      // Reserved IP assign, then unassign (write-only on the server: read through the IP).
      const withIp = yield* step({ ...big, reservedIpIds: [ip] });
      expect(withIp.ops).toEqual(["assign_reserved_ip"]);
      expect(withIp.attrs.reservedIpIds).toEqual([ip]);
      expect((yield* sdk(Cloud.getReservedIp({ id: ip }))).serverId).toEqual(id);
      const noIp = yield* step({ ...big, reservedIpIds: [] });
      expect(noIp.ops).toEqual(["unassign_reserved_ip"]);
      expect((yield* sdk(Cloud.getReservedIp({ id: ip }))).serverId ?? null).toEqual(null);

      // Still the same server throughout.
      expect(noIp.attrs.id).toEqual(id);
      yield* stack.destroy();
      expect(yield* isGone(id)).toBe(true);
      yield* sdk(Cloud.deleteReservedIp({ id: ip }));
      yield* sdk(Cloud.deleteSshKey({ slug: opsKey }));
      yield* sdk(Cloud.deleteNetwork({ id: network }));
      yield* sdk(Cloud.deleteFirewall({ id: firewall }));
      yield* sdk(Cloud.deleteFirewall({ id: firewall2 }));
    }),
  options,
);

run(
  "a list prop left out is not managed: keys attached elsewhere stay",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const other = name("server-foreign-key");
      yield* createKey(other);
      const props = { ...team, serverType: "AM1", image: "ubuntu-26-04", metadata: { v: "1" } };
      const server = yield* stack.deploy(BetterStack.Cloud.Server("web", props));
      // Someone else (an SshKey's serverIds) attaches a key.
      yield* sdk(Cloud.attachSshKey({ slug: other, serverIds: [server.id] }));
      yield* stack.deploy(BetterStack.Cloud.Server("web", { ...props, metadata: { v: "2" } }));
      expect((yield* getServer(server.id))?.sshKeys).toContain(other);
      yield* stack.destroy();
      // Delete detached every key, the foreign one too, so it can be deleted.
      yield* sdk(Cloud.deleteSshKey({ slug: other }));
      expect(yield* getKey(other)).toBeUndefined();
    }),
  options,
);

run(
  "replace via a create-only field (image): a new server and deploy key, the old ones deleted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, serverType: "AM1" };
      const first = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, image: "ubuntu-24-04" }),
      );
      const second = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, image: "ubuntu-26-04" }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.image).toEqual("ubuntu-26-04");
      expect(second.deployKeySlug).not.toEqual(first.deployKeySlug);
      expect(yield* isGone(first.id)).toBe(true);
      expect(yield* getKey(first.deployKeySlug!)).toBeUndefined();
      expect((yield* getServer(second.id))?.status).toEqual("running");
      yield* stack.destroy();
      expect(yield* isGone(second.id)).toBe(true);
    }),
  options,
);

run(
  "nestedVirtualization replaces the server, but not when it spells out the default",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, serverType: "AM1", image: "ubuntu-26-04" };
      const first = yield* stack.deploy(BetterStack.Cloud.Server("web", props));
      const same = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, nestedVirtualization: false }),
      );
      expect(same.id).toEqual(first.id);
      const second = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, nestedVirtualization: true }),
      );
      expect(second.id).not.toEqual(first.id);
      expect(second.nestedVirtualization).toEqual(true);
      yield* stack.destroy();
    }),
  options,
);

run(
  "replace keeping an explicit name deletes the old server first",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, name: name("server-replace-named"), serverType: "AM1" };
      const first = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, image: "ubuntu-24-04" }),
      );
      const mark = mock.mark();
      const second = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...props,
          image: "ubuntu-24-04",
          userData: "#cloud-config\npackages:\n  - nginx\n",
        }),
      );
      const ops = opsSince(mark);
      expect(ops.indexOf("delete_server")).toBeLessThan(ops.indexOf("create_server"));
      expect(second.id).not.toEqual(first.id);
      expect(second.name).toEqual(props.name);
      // A document of your own is sent unchanged (no bootstrap merged in).
      expect(createBody(props.name)?.user_data).toEqual("#cloud-config\npackages:\n  - nginx\n");
      yield* stack.destroy();
    }),
  options,
);

run(
  "delete with SSH keys attached detaches them first, so the keys can be deleted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const slug = name("server-held-key");
      const server = yield* stack.deploy(
        Effect.gen(function* () {
          const key = yield* BetterStack.Cloud.SshKey("laptop", {
            ...team,
            slug,
            publicKey: KEY,
          });
          return yield* BetterStack.Cloud.Server("api", {
            ...team,
            name: name("server-api-1"),
            serverType: "AM1",
            image: "ubuntu-26-04",
            term: "monthly",
            sshKeys: [key.slug],
            metadata: { role: "api" },
          });
        }),
      );
      expect([...server.sshKeys].sort()).toEqual([slug, server.deployKeySlug!].sort());
      const mark = mock.mark();
      yield* stack.destroy();
      const ops = opsSince(mark).filter((op) => op !== "get_server");
      // The server detaches both its keys before it is deleted...
      const beforeDelete = ops.slice(0, ops.indexOf("delete_server"));
      expect(beforeDelete.filter((op) => op === "detach_ssh_key").length).toEqual(2);
      // ...and the SshKey resource then detaches its key from every server (`all`) before its
      // own delete (finding Y18.a): one more detach, after the server's delete.
      expect(
        ops.slice(ops.indexOf("delete_server")).filter((op) => op === "detach_ssh_key").length,
      ).toEqual(1);
      expect(yield* isGone(server.id)).toBe(true);
      expect(yield* getKey(slug)).toBeUndefined();
      expect(yield* getKey(server.deployKeySlug!)).toBeUndefined();
    }),
  options,
);

run(
  "networking: a network and a firewall from the same stack",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = yield* stack.deploy(
        Effect.gen(function* () {
          const network = yield* BetterStack.Cloud.Network("private", {
            ...team,
            ipPrefix: "10.0.0.0",
            ipPrefixLength: 24,
          });
          const firewall = yield* BetterStack.Cloud.Firewall("public", { ...team });
          return yield* BetterStack.Cloud.Server("web", {
            ...team,
            serverType: "AM1",
            image: "ubuntu-26-04",
            networkIds: [network.id],
            firewallIds: [firewall.id],
          });
        }),
      );
      expect(server.networkIds.length).toEqual(1);
      expect(server.firewallIds.length).toEqual(1);
      expect((yield* getServer(server.id))?.networkIds).toEqual(server.networkIds);
      yield* stack.destroy();
      expect(yield* isGone(server.id)).toBe(true);
    }),
  options,
);

run(
  "a server deleted out of band is created again",
  (stack) =>
    Effect.gen(function* () {
      // A retry of this test in the same process finds a row whose destroy is refused
      // (`ServerDeployKeysHeld`, the destroyed server still holds its key): release the
      // destroyed servers the mock still lists, then destroy again.
      yield* stack.destroy().pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            for (const s of mock.all("cloud", "server")) {
              if (s.attributes.status === "destroyed") mock.remove("cloud", "server", s.id);
            }
          }).pipe(Effect.andThen(stack.destroy())),
        ),
      );
      const props = { ...team, serverType: "AM1", image: "ubuntu-26-04" };
      const first = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, metadata: { v: "1" } }),
      );
      // As the API behaved until December 2026: a destroyed server's record keeps holding its keys.
      mock.configure({ destroyedHolderPurge: Number.POSITIVE_INFINITY });
      // Out of band: delete the server (still holding its deploy key); it keeps answering `destroyed`.
      yield* sdk(Cloud.deleteServer({ id: first.id }));
      // The delete is asynchronous: let the API finish it.
      mock.settle();
      expect((yield* getServer(first.id))?.status).toEqual("destroyed");
      const again = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, metadata: { v: "2" } }),
      );
      expect(again.id).not.toEqual(first.id);
      expect((yield* getServer(again.id))?.status).toEqual("running");
      expect(withoutOwner((yield* getServer(again.id))?.metadata)).toEqual({ v: "2" });
      // The first server's deploy key: the API refuses its delete while the destroyed server's
      // record still holds it, so the (bounded) retries end with the slug kept on the new
      // server's attributes instead of stalling the deploy or forgetting it.
      expect(again.staleDeployKeySlugs).toEqual([first.deployKeySlug]);
      const refused = mock
        .requests()
        .filter(
          (r) => r.operationId === "delete_ssh_key" && r.path.endsWith(`/${first.deployKeySlug}`),
        );
      expect(refused.length).toBeGreaterThan(1);
      expect(refused.every((r) => r.status === 409)).toBe(true);
      // Destroy fails while it is still held (typed), so the state row stays...
      const held = yield* Effect.flip(stack.destroy());
      expect(JSON.stringify(held)).toContain("ServerDeployKeysHeld");
      expect(yield* isGone(again.id)).toBe(true);
      // ...and once the API releases the destroyed server, the next destroy deletes the key.
      mock.configure({ destroyedHolderPurge: 0 });
      yield* stack.destroy();
      const deleted = mock
        .requests()
        .filter(
          (r) => r.operationId === "delete_ssh_key" && r.path.endsWith(`/${first.deployKeySlug}`),
        );
      expect(deleted.at(-1)?.status).toBeLessThan(300);
    }),
  options,
);

run(
  "SSH readiness: the deploy retries the probe until SSH answers",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The first two logins are refused, as while sshd is still starting.
      refuseNext = 2;
      const before = probes.length;
      const serverName = name("server-ssh-retry");
      const server = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          name: serverName,
          serverType: "AM1",
          image: "ubuntu-26-04",
          userData: `#!/bin/bash
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y nginx
systemctl enable --now nginx`,
        }),
      );
      const mine = probes.slice(before).filter((p) => p.host === server.sshHost);
      expect(mine.length).toEqual(3);
      expect(refuseNext).toEqual(0);
      yield* stack.destroy();
    }),
  alone,
);

run(
  "bootstrap: false makes a plain server: no deploy key, no SSH check",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const slug = name("server-plain-key");
      yield* createKey(slug);
      const plainName = name("server-plain");
      const server = yield* stack.deploy(
        BetterStack.Cloud.Server("plain", {
          ...team,
          name: plainName,
          serverType: "AM1",
          image: "ubuntu-26-04",
          sshKeys: [slug],
          bootstrap: false,
        }),
      );
      expect(server.sshHost).toEqual(expect.any(String));
      expect(server.privateKey).toBeUndefined();
      expect(server.deployKeySlug).toBeUndefined();
      expect(server.sshKeys).toEqual([slug]);
      expect(createBody(plainName)).toBeDefined();
      expect(createBody(plainName)?.user_data).toBeUndefined();
      expect(probes.some((p) => p.host === server.sshHost)).toBe(false);
      yield* stack.destroy();
      yield* sdk(Cloud.deleteSshKey({ slug }));
    }),
  options,
);

run(
  "SSH that never answers fails the deploy with a typed WaitTimeout",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const serverName = name("server-ssh-never");
      const props = { ...team, name: serverName, serverType: "AM1", image: "ubuntu-26-04" };
      refuseNext = Number.POSITIVE_INFINITY;
      const error = yield* Effect.flip(stack.deploy(BetterStack.Cloud.Server("web", props)));
      refuseNext = 0;
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { phase?: string }).phase).toEqual("ssh");
      // The server is running, only SSH failed: it is kept, and the next deploy takes it back.
      const left = mock
        .all("cloud", "server")
        .filter((s) => s.attributes.name === serverName && !s.deleted);
      expect(left.length).toEqual(1);
      const again = yield* stack.deploy(BetterStack.Cloud.Server("web", props));
      expect(again.id).toEqual(left[0]!.id);
      expect(again.privateKey).toBeDefined();
      expect(probes.at(-1)?.host).toEqual(again.sshHost);
      expect(Redacted.value(probes.at(-1)!.privateKey)).toEqual(Redacted.value(again.privateKey!));
      // Only the new deploy key is on the server; the lost one was removed.
      expect((yield* getServer(again.id))?.sshKeys).toEqual([again.deployKeySlug]);
      yield* stack.destroy();
      expect(yield* isGone(again.id)).toBe(true);
    }),
  alone,
);

run(
  "a failure status during the create wait is a typed WaitFailed, and the server is deleted",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.setPolls({ create_server: 3, rescale_server: 2 });
      const serverName = name("server-fails");
      mock.failNext(
        { operationId: "get_server" },
        { status: 200, body: { status: "stopped", name: serverName } },
      );
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Server("web", {
            ...team,
            name: serverName,
            serverType: "AM1",
            image: "ubuntu-26-04",
          }),
        ),
      );
      expect(error._tag).toEqual("WaitFailed");
      expect((error as { phase?: string }).phase).toEqual("create");
      // Cleaned up: the server and its deploy key are gone.
      const servers = mock.all("cloud", "server").filter((s) => s.attributes.name === serverName);
      expect(servers.length).toEqual(1);
      expect(servers[0]!.deleted).toBe(true);
      const keys = (servers[0]!.attributes.ssh_keys as Array<string> | undefined) ?? [];
      for (const slug of keys) expect(yield* getKey(slug)).toBeUndefined();
      yield* stack.destroy();
    }),
  alone,
);

impatient.test.provider.skipIf(mode !== "offline")(
  "a create that outlives its budget is a typed WaitTimeout; the next deploy takes the server back",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.setPolls({ create_server: 1000, rescale_server: 2 });
      const serverName = name("server-slow");
      const props = { ...team, name: serverName, serverType: "AM1", image: "ubuntu-26-04" };
      const error = yield* Effect.flip(stack.deploy(BetterStack.Cloud.Server("web", props)));
      mock.setPolls({ create_server: 3, rescale_server: 2 });
      expect(error._tag).toEqual("WaitTimeout");
      expect((error as { phase?: string }).phase).toEqual("create");
      const left = mock
        .all("cloud", "server")
        .filter((s) => s.attributes.name === serverName && !s.deleted);
      expect(left.length).toEqual(1);
      // The server booted meanwhile: settle it out of band, then redeploy.
      mock.update("cloud", "server", left[0]!.id, { status: "running" });
      const again = yield* stack.deploy(BetterStack.Cloud.Server("web", props));
      expect(again.id).toEqual(left[0]!.id);
      expect(again.privateKey).toBeDefined();
      // The lost deploy key was replaced by a new one the stack holds.
      expect((yield* getServer(again.id))?.sshKeys).toEqual([again.deployKeySlug]);
      expect(
        mock.all("cloud", "server").filter((s) => s.attributes.name === serverName).length,
      ).toEqual(1);
      yield* stack.destroy();
      expect(yield* isGone(again.id)).toBe(true);
    }),
  alone,
);

adopting.test.provider.skipIf(mode !== "offline")(
  "an existing server with the same name is adopted and gets a deploy key",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.setPolls({ create_server: 0 });
      const serverName = name("server-adopt");
      const existing = yield* sdk(
        Cloud.createServer({
          ...team,
          name: serverName,
          serverType: "AM1",
          image: "ubuntu-26-04",
          sshKeys: ["their-key"],
        }),
      );
      mock.setPolls({ create_server: 3, rescale_server: 2 });
      const adopted = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          name: serverName,
          serverType: "AM1",
          image: "ubuntu-26-04",
          metadata: { from: "stack" },
        }),
      );
      expect(adopted.id).toEqual(String(existing.id));
      expect(adopted.privateKey).toBeDefined();
      const live = yield* getServer(adopted.id);
      expect(withoutOwner(live?.metadata)).toEqual({ from: "stack" });
      expect(live?.sshKeys).toEqual(["their-key", adopted.deployKeySlug]);
      yield* stack.destroy();
      expect(yield* isGone(adopted.id)).toBe(true);
    }),
  alone,
);

run(
  "an invalid server type fails with a typed 422",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      mock.failNext({ operationId: "create_server" }, { status: 422 });
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Server("bad", { ...team, serverType: "NOPE", image: "ubuntu-26-04" }),
        ),
      );
      expect(error._tag).toEqual("ValidationFailed");
      // The deploy key minted for the failed create is deleted again.
      const keys = mock.all("cloud", "ssh_key").filter((k) => !k.deleted);
      expect(keys.some((k) => String(k.attributes.slug).includes("-bad-deploy-"))).toBe(false);
      yield* stack.destroy();
    }),
  alone,
);

run(
  "user data over 32 KiB fails before anything is created",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const mark = mock.mark();
      const error = yield* Effect.flip(
        stack.deploy(
          BetterStack.Cloud.Server("huge", {
            ...team,
            serverType: "AM1",
            image: "ubuntu-26-04",
            userData: `#!/bin/bash\n${"echo hi\n".repeat(5000)}`,
          }),
        ),
      );
      expect(error._tag).toEqual("ServerUserDataTooLarge");
      expect(
        mock.requests({ since: mark } as never).filter((r) => r.method !== "GET").length,
      ).toEqual(0);
      yield* stack.destroy();
    }),
  options,
);

run(
  "lookup by name: the documented example",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const server = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          name: name("server-lookup"),
          serverType: "AM1",
          image: "ubuntu-26-04",
        }),
      );
      const found = yield* stack.deploy(
        Effect.gen(function* () {
          yield* BetterStack.Cloud.Server("web", {
            ...team,
            name: name("server-lookup"),
            serverType: "AM1",
            image: "ubuntu-26-04",
          });
          const existing = BetterStack.Cloud.Server.lookup({ name: name("server-lookup") });
          return existing;
        }),
      );
      expect(found?.id).toEqual(server.id);
      yield* stack.destroy();
    }),
  options,
);

/** The server node's action in a plan. */
const serverAction = (plan: unknown, fqn: string) =>
  (plan as { resources: Record<string, { action: string } | undefined> }).resources[fqn]?.action;

run(
  "a replacing prop pointing at a resource created in the same deploy replaces the server (finding Y1)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, serverType: "AM1", image: "ubuntu-26-04" };
      const first = yield* stack.deploy(BetterStack.Cloud.Server("web", props));
      const withGroup = Effect.gen(function* () {
        const group = yield* BetterStack.Cloud.PlacementGroup("Group", {
          ...team,
          name: name("server-y1-group"),
          placementType: "spread",
        });
        return yield* BetterStack.Cloud.Server("web", { ...props, placementGroupId: group.id });
      });
      // The group is new, so its id is unknown at plan time: the server must still be replaced.
      expect(serverAction(yield* stack.plan(withGroup), "web")).toEqual("replace");
      const second = yield* stack.deploy(withGroup);
      expect(second.id).not.toEqual(first.id);
      expect((yield* getServer(second.id))?.placementGroupId).toEqual(second.placementGroupId);
      expect(second.placementGroupId).toEqual(expect.any(String));
      expect(yield* isGone(first.id)).toBe(true);
      yield* stack.destroy();
    }),
  options,
);

run(
  "reserved IPs: a boot address is never unassigned (removing it replaces); one added later is assigned and unassigned in place (finding Y3)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const boot = String((yield* sdk(Cloud.createReservedIp({ ...team, type: "ipv4" }))).id);
      const extra = String((yield* sdk(Cloud.createReservedIp({ ...team, type: "ipv4" }))).id);
      const props = { ...team, serverType: "AM1", image: "ubuntu-26-04" };
      const deploy = (reservedIpIds: Array<string>) =>
        BetterStack.Cloud.Server("web", { ...props, reservedIpIds });
      const created = yield* stack.deploy(deploy([boot]));
      expect(created.bootReservedIpIds).toEqual([boot]);
      expect((yield* sdk(Cloud.getReservedIp({ id: boot }))).serverId).toEqual(created.id);
      // The API refuses to unassign it (the mock models `ip_is_primary`).
      const refused = yield* Effect.flip(sdk(Cloud.unassignReservedIp({ id: boot })));
      expect(refused._tag).toEqual("IpIsPrimary");

      // Add one, remove it again: in place, and the boot address is left alone.
      const mark = mock.mark();
      const added = yield* stack.deploy(deploy([boot, extra]));
      expect(added.id).toEqual(created.id);
      expect(opsSince(mark)).toContain("assign_reserved_ip");
      const mark2 = mock.mark();
      const removed = yield* stack.deploy(deploy([boot]));
      expect(removed.id).toEqual(created.id);
      const ops = mock.requests({ since: mark2 } as never);
      expect(
        ops.filter((r) => r.operationId === "unassign_reserved_ip").map((r) => r.path),
      ).toEqual([expect.stringContaining(extra)]);
      expect((yield* sdk(Cloud.getReservedIp({ id: extra }))).serverId ?? null).toEqual(null);

      // Removing the boot address can't happen in place: the plan replaces the server.
      expect(serverAction(yield* stack.plan(deploy([])), "web")).toEqual("replace");
      yield* stack.destroy();
      yield* sdk(Cloud.deleteReservedIp({ id: boot })).pipe(Effect.ignore);
      yield* sdk(Cloud.deleteReservedIp({ id: extra })).pipe(Effect.ignore);
    }),
  options,
);

run(
  "a rescale whose first read still answers the old state is not a failure (finding Y7)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, image: "ubuntu-26-04" };
      const first = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, serverType: "AM1" }),
      );
      // The first read after the rescale call: `running` with the OLD type (a stale read).
      // (Two answers: the reconcile's own read before the call, then the first read after it.)
      const stale = { ...mock.get("cloud", "server", first.id)!.attributes, id: first.id };
      mock.failNext({ operationId: "get_server" }, { status: 200, body: stale, times: 2 });
      const rescaled = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, serverType: "AM2" }),
      );
      expect(rescaled.id).toEqual(first.id);
      expect(rescaled.serverType).toEqual("AM2");
      yield* stack.destroy();
    }),
  alone,
);

run(
  "read keeps what only state knows: stale deploy key slugs and boot addresses (finding Y13)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const props = { ...team, serverType: "AM1", image: "ubuntu-26-04" };
      const created = yield* stack.deploy(BetterStack.Cloud.Server("web", props));
      const provider = yield* Provider.findProvider(BetterStack.Cloud.Server);
      const output = {
        ...created,
        staleDeployKeySlugs: ["old-deploy-key"],
        bootReservedIpIds: ["ip-1"],
      } as BetterStack.Cloud.ServerAttributes;
      const read = yield* provider.read!({
        id: "web",
        fqn: "web",
        instanceId: "i",
        olds: props as never,
        output,
      } as never);
      expect((read as BetterStack.Cloud.ServerAttributes).staleDeployKeySlugs).toEqual([
        "old-deploy-key",
      ]);
      expect((read as BetterStack.Cloud.ServerAttributes).bootReservedIpIds).toEqual(["ip-1"]);
      yield* stack.destroy();
    }),
  options,
);

run(
  "a reserved IP already assigned here out of band: the refused assign is checked against the IP, not the SSH keys (finding Y3)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const ip = String((yield* sdk(Cloud.createReservedIp({ ...team, type: "ipv4" }))).id);
      const props = { ...team, serverType: "AM1", image: "ubuntu-26-04" };
      const created = yield* stack.deploy(BetterStack.Cloud.Server("web", props));
      yield* sdk(Cloud.assignReservedIp({ id: ip, serverId: created.id }));
      // The API refuses the second assign (409): the deploy must see the IP is already here.
      mock.failNext({ operationId: "assign_reserved_ip" }, { status: 409 });
      const again = yield* stack.deploy(
        BetterStack.Cloud.Server("web", { ...props, reservedIpIds: [ip] }),
      );
      expect(again.reservedIpIds).toEqual([ip]);
      expect((yield* sdk(Cloud.getReservedIp({ id: ip }))).serverId).toEqual(created.id);
      yield* stack.destroy();
      yield* sdk(Cloud.deleteReservedIp({ id: ip })).pipe(Effect.ignore);
    }),
  alone,
);

/** Every JSON state row of a stack under `.alchemy/state`. */
const stateRows = (stackName: string, stage: string) => {
  const dir = join(process.cwd(), ".alchemy", "state", stackName, stage);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => readFileSync(join(dir, file), "utf8"));
};

run(
  "SSH host keys (finding Y9): the bootstrap installs a locally generated host key that every login requires; own userData is trust-on-first-use",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const pinnedName = name("server-hostkey-pinned");
      const pinned = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          name: pinnedName,
          serverType: "AM1",
          image: "ubuntu-26-04",
        }),
      );
      expect(pinned.hostKeyTrust).toEqual("pinned");
      expect(pinned.hostPublicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
      // The first boot document installs exactly that key, before the package installs.
      const userData = String(createBody(pinnedName)?.user_data);
      expect(userData).toMatch(/^#!\/bin\/bash/);
      expect(userData).toContain("cat > /etc/ssh/ssh_host_ed25519_key <<'ALCHEMY_HOST_KEY'");
      expect(userData).toContain(pinned.hostPublicKey!);
      expect(userData.indexOf("ssh_host_ed25519_key")).toBeLessThan(userData.indexOf("apt-get"));
      const hostPrivate =
        /-----BEGIN OPENSSH PRIVATE KEY-----[\s\S]+?-----END OPENSSH PRIVATE KEY-----/.exec(
          userData,
        )![0];
      // The readiness login already required it.
      const probe = probes.filter((p) => p.host === pinned.sshHost).at(-1)!;
      expect(probe.hostKey).toEqual(pinned.hostPublicKey);
      // The host's private key is in the user data only: never in state.
      const rows = stateRows(stack.name, stack.stage);
      expect(rows.length).toBeGreaterThan(0);
      // (Lines 3-4 of the key hold its secret half; line 1 is the same header for every key.)
      const secretLine = hostPrivate.split("\n")[4]!;
      expect(secretLine.length).toBeGreaterThan(40);
      for (const row of rows) expect(row.replaceAll("\\n", "\n")).not.toContain(secretLine);
      // (Positive control: the deploy key's secret line IS found by the same check.)
      const deployLine = Redacted.value(pinned.privateKey!).split("\n")[4]!;
      expect(rows.some((row) => row.replaceAll("\\n", "\n").includes(deployLine))).toBe(true);
      yield* stack.destroy();

      // Your own userData can't carry the key: the key shown at the first login is recorded.
      const tofu = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          name: name("server-hostkey-tofu"),
          serverType: "AM1",
          image: "ubuntu-26-04",
          userData: "#cloud-config\npackages: [htop]\n",
        }),
      );
      expect(tofu.hostKeyTrust).toEqual("first-use");
      expect(tofu.hostPublicKey).toEqual(LEARNED_HOST_KEY);
      const userData2 = String(createBody(name("server-hostkey-tofu"))?.user_data);
      expect(userData2).not.toContain("ssh_host_ed25519_key");
      yield* stack.destroy();

      // bootstrap: false: no deploy key, no login, no host key known.
      const plain = yield* stack.deploy(
        BetterStack.Cloud.Server("web", {
          ...team,
          name: name("server-hostkey-plain"),
          serverType: "AM1",
          image: "ubuntu-26-04",
          sshKeys: ["own-key"],
          bootstrap: false,
        }),
      );
      expect(plain.hostPublicKey).toBeUndefined();
      expect(plain.hostKeyTrust).toBeUndefined();
      yield* stack.destroy();
    }),
  options,
);

run(
  "a create refused with PaymentRequired that materialises after paying is found by its marker and converged, never created twice (finding Y18.c)",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const serverName = name("server-paid-later");
      const props = { ...team, name: serverName, serverType: "AM1", image: "ubuntu-26-04" };
      // The account's first billable create: 402 with the payment link.
      mock.failNext(
        { operationId: "create_server" },
        {
          status: 402,
          body: {
            error: {
              code: "payment_required",
              message: "Open this link to pay for your first purchase.",
              first_purchase: "https://betterstack.com/pay/abc123",
            },
          },
        },
      );
      const refused = yield* Effect.flip(stack.deploy(BetterStack.Cloud.Server("web", props)));
      expect(refused._tag).toEqual("PaymentRequired");
      expect((refused as { message: string }).message).toContain(
        "https://betterstack.com/pay/abc123",
      );
      const request = mock
        .requests()
        .filter(
          (r) =>
            r.operationId === "create_server" && (r.body as { name?: string })?.name === serverName,
        )
        .at(-1)!;
      expect(request.status).toEqual(402);
      // Paying through the link creates the server FROM THE REFUSED REQUEST (live, 2026-12-01):
      // same name, same ownership marker, same keys.
      const body = request.body as Record<string, unknown>;
      const paid = mock.seed("cloud", "server", {
        name: body.name,
        server_type: body.server_type,
        image: body.image,
        metadata: body.metadata,
        ssh_keys: body.ssh_keys,
        status: "running",
        team_id: "t1",
        ip_addresses: [{ id: "v4-paid", ip: "203.0.113.250", type: "ipv4", reserved_ip: false }],
      }).id;
      const creates = () =>
        mock.requests().filter((r) => r.operationId === "create_server" && r.status < 300).length;
      const before = creates();
      // The next deploy finds it by its exact generation marker and converges it.
      const recovered = yield* stack.deploy(BetterStack.Cloud.Server("web", props));
      expect(recovered.id).toEqual(paid);
      expect(creates()).toEqual(before);
      // Its deploy key was deleted with the refused create: a new one is installed, and the
      // host key, never seen before, is trusted on first use.
      expect(recovered.deployKeySlug).toEqual(expect.any(String));
      expect(recovered.sshKeys).toContain(recovered.deployKeySlug);
      expect(recovered.hostKeyTrust).toEqual("first-use");
      yield* stack.destroy();
      expect(yield* isGone(paid)).toBe(true);
    }),
  alone,
);
